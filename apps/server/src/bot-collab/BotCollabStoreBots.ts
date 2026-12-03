import {
  BOT_OVERRIDE_KEYS,
  DEFAULT_BOT_STALE_ITEMS,
  decodeBotStaleItemsSettings,
  type BotStaleItemsSettings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import {
  type BotPatrolSettings,
  type BotRecord,
  type BotTeamChangeRecord,
  type BotTidySettings,
} from "./types.ts";
import type { BotCollabStore } from "./BotCollabStore.ts";
import type { StoreCtx } from "./BotCollabStoreCtx.ts";
import {
  type RawBotRow,
  type RawTeamChangeRow,
  encodeJson,
  decodeBot,
  decodeTeamChange,
} from "./BotCollabStoreShared.ts";

export const makeBotsOps = (ctx: StoreCtx) => {
  const { sql, bumpSnapshot } = ctx;

  const listBots: BotCollabStore["Service"]["listBots"] = () =>
    sql<RawBotRow>`
      SELECT * FROM bot_collab_bots
      WHERE deleted_at IS NULL
      ORDER BY created_at ASC
    `.pipe(
      Effect.map((rows) => rows.map(decodeBot)),
      Effect.orDie,
    );

  const getBot: BotCollabStore["Service"]["getBot"] = (botId) =>
    sql<RawBotRow>`
      SELECT * FROM bot_collab_bots
      WHERE id = ${botId} AND deleted_at IS NULL
      LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? decodeBot(rows[0]) : null)),
      Effect.orDie,
    );

  const getBotByHomeThread: BotCollabStore["Service"]["getBotByHomeThread"] = (homeThreadId) =>
    sql<RawBotRow>`
      SELECT * FROM bot_collab_bots
      WHERE home_thread_id = ${homeThreadId} AND deleted_at IS NULL
      LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? decodeBot(rows[0]) : null)),
      Effect.orDie,
    );

  const insertBot: BotCollabStore["Service"]["insertBot"] = (bot) => {
    const staleItems = bot.staleItems ?? decodeBotStaleItemsSettings(undefined, bot.staleAfterDays);
    return sql
      .withTransaction(
        Effect.gen(function* () {
          // New bots sit after every living row, including ones that were never reordered (order 0).
          const rows = yield* sql<{ next_order: number | null }>`
            SELECT COALESCE(MAX(sidebar_order), 0) + 10 AS next_order
            FROM bot_collab_bots
            WHERE deleted_at IS NULL
          `;
          const stored: BotRecord = {
            ...bot,
            staleItems,
            staleAfterDays: staleItems.on ? staleItems.days : null,
            sidebarOrder: rows[0]?.next_order ?? 10,
          };
          yield* sql`
            INSERT INTO bot_collab_bots (
              id, name, avatar_json, description, instructions, project_id, home_thread_id,
              home_dir, tidy_json, patrol_json, worker_model_json, stale_after_days, stale_items_on,
              wrap_up_json, work_limit_minutes, next_item_number, paused, sidebar_order, role,
              created_by_bot_id, overrides_json, created_at, updated_at, deleted_at
            ) VALUES (
              ${stored.id}, ${stored.name}, ${encodeJson(stored.avatar)}, ${stored.description},
              ${stored.instructions}, ${stored.projectId}, ${stored.homeThreadId},
              ${stored.homeDir}, ${encodeJson(stored.tidy)}, ${encodeJson(stored.patrol)},
              ${stored.workerModelSelection ? encodeJson(stored.workerModelSelection) : null},
              ${staleItems.days}, ${staleItems.on ? 1 : 0},
              ${stored.wrapUp ? encodeJson(stored.wrapUp) : null}, ${stored.workLimitMinutes ?? 0},
              ${stored.nextItemNumber},
              ${stored.paused ? 1 : 0}, ${stored.sidebarOrder ?? 0},
              ${stored.role === "lead" ? "lead" : "member"}, ${stored.createdByBotId ?? null},
              ${encodeJson(stored.overrides)},
              ${stored.createdAt},
              ${stored.updatedAt}, ${stored.deletedAt}
            )
          `;
          return stored;
        }),
      )
      .pipe(
        Effect.tap(() => bumpSnapshot),
        Effect.orDie,
      );
  };

  const insertTeamChange: BotCollabStore["Service"]["insertTeamChange"] = (change) =>
    sql`
      INSERT INTO bot_collab_team_changes (
        id, actor_bot_id, target_bot_id, kind, summary, before_json, after_json, created_at, undone_at
      ) VALUES (
        ${change.id}, ${change.actorBotId}, ${change.targetBotId}, ${change.kind}, ${change.summary},
        ${encodeJson(change.before)}, ${encodeJson(change.after)}, ${change.createdAt}, ${change.undoneAt}
      )
    `.pipe(
      Effect.tap(() => bumpSnapshot),
      Effect.as(change),
      Effect.orDie,
    );

  const getTeamChange: BotCollabStore["Service"]["getTeamChange"] = (changeId) =>
    sql<RawTeamChangeRow>`
      SELECT * FROM bot_collab_team_changes WHERE id = ${changeId} LIMIT 1
    `.pipe(
      Effect.map((rows) => (rows[0] ? decodeTeamChange(rows[0]) : null)),
      Effect.orDie,
    );

  const listTeamChanges: BotCollabStore["Service"]["listTeamChanges"] = (limit) =>
    sql<RawTeamChangeRow>`
      SELECT * FROM bot_collab_team_changes ORDER BY created_at DESC LIMIT ${limit}
    `.pipe(
      Effect.map((rows): ReadonlyArray<BotTeamChangeRecord> => rows.map(decodeTeamChange)),
      Effect.orDie,
    );

  const countTeamChangesSince: BotCollabStore["Service"]["countTeamChangesSince"] = (input) =>
    sql<{ readonly total: number }>`
      SELECT COUNT(*) AS total FROM bot_collab_team_changes
      WHERE actor_bot_id = ${input.actorBotId} AND created_at >= ${input.sinceIso}
    `.pipe(
      Effect.map((rows) => Number(rows[0]?.total ?? 0)),
      Effect.orDie,
    );

  /** Marks a change taken back; false when it already was, so two clicks undo once. */
  const markTeamChangeUndone: BotCollabStore["Service"]["markTeamChangeUndone"] = (input) =>
    sql<{ readonly id: string }>`
      UPDATE bot_collab_team_changes
      SET undone_at = ${input.now}
      WHERE id = ${input.changeId} AND undone_at IS NULL
      RETURNING id
    `.pipe(
      Effect.tap((rows) => (rows.length > 0 ? bumpSnapshot : Effect.void)),
      Effect.map((rows) => rows.length > 0),
      Effect.orDie,
    );

  const reorderBots: BotCollabStore["Service"]["reorderBots"] = (botIds) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<{
            id: string;
            sidebar_order: number | null;
            created_at: string;
          }>`
            SELECT id, sidebar_order, created_at FROM bot_collab_bots
            WHERE deleted_at IS NULL
          `;
          const live = [...rows].sort((a, b) => {
            const order = (a.sidebar_order ?? 0) - (b.sidebar_order ?? 0);
            if (order !== 0) return order;
            return a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id);
          });
          const liveIds = new Set(live.map((row) => row.id));
          const seen = new Set<string>();
          const requested: string[] = [];
          for (const id of botIds) {
            if (!liveIds.has(id) || seen.has(id)) continue;
            seen.add(id);
            requested.push(id);
          }
          const ordered = [
            ...requested,
            ...live.map((row) => row.id).filter((id) => !seen.has(id)),
          ];
          const unchanged =
            ordered.length === live.length && ordered.every((id, index) => id === live[index]?.id);
          if (!unchanged) {
            for (let index = 0; index < ordered.length; index += 1) {
              yield* sql`
                UPDATE bot_collab_bots
                SET sidebar_order = ${(index + 1) * 10}
                WHERE id = ${ordered[index]} AND deleted_at IS NULL
              `;
            }
          }
          return { ordered, changed: !unchanged };
        }),
      )
      .pipe(
        Effect.tap(({ changed }) => (changed ? bumpSnapshot : Effect.void)),
        Effect.map(({ ordered }) => ordered),
        Effect.orDie,
      );

  const updateBot: BotCollabStore["Service"]["updateBot"] = Effect.fn("BotCollabStore.updateBot")(
    function* (input) {
      const next = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<RawBotRow>`
              SELECT * FROM bot_collab_bots
              WHERE id = ${input.botId} AND deleted_at IS NULL
              LIMIT 1
            `;
            const existing = rows[0] ? decodeBot(rows[0]) : null;
            if (!existing) return null;
            const existingStaleItems =
              existing.staleItems ??
              decodeBotStaleItemsSettings(undefined, existing.staleAfterDays) ??
              DEFAULT_BOT_STALE_ITEMS;
            const nextStaleItems: BotStaleItemsSettings =
              input.staleItems !== undefined
                ? input.staleItems
                : input.staleAfterDays === undefined
                  ? existingStaleItems
                  : input.staleAfterDays === null
                    ? { on: false, days: existingStaleItems.days }
                    : { on: true, days: input.staleAfterDays };
            const updated: BotRecord = {
              ...existing,
              name: input.name ?? existing.name,
              avatar: input.avatar ?? existing.avatar,
              description: input.description ?? existing.description,
              instructions: input.instructions ?? existing.instructions,
              projectId: input.projectId ?? existing.projectId,
              homeThreadId: input.homeThreadId ?? existing.homeThreadId,
              homeDir: input.homeDir ?? existing.homeDir,
              tidy: { ...existing.tidy, ...input.tidyPatch },
              patrol: { ...existing.patrol, ...input.patrolPatch },
              workerModelSelection:
                input.workerModelSelection === undefined
                  ? existing.workerModelSelection
                  : input.workerModelSelection,
              staleAfterDays: nextStaleItems.on ? nextStaleItems.days : null,
              staleItems: nextStaleItems,
              wrapUp: input.wrapUp ?? existing.wrapUp,
              workLimitMinutes: input.workLimitMinutes ?? existing.workLimitMinutes ?? 0,
              overrides: BOT_OVERRIDE_KEYS.filter(
                (key) => existing.overrides.includes(key) || input.addOverrides?.includes(key),
              ),
              paused: input.paused ?? existing.paused,
              role: input.role ?? existing.role ?? "member",
              updatedAt: input.updatedAt,
            };
            // One lead at most: naming a new one stands the old one down in the same write.
            if (updated.role === "lead" && existing.role !== "lead") {
              yield* sql`
                UPDATE bot_collab_bots
                SET role = 'member', updated_at = ${updated.updatedAt}
                WHERE role = 'lead' AND id <> ${updated.id}
              `;
            }
            yield* sql`
              UPDATE bot_collab_bots
              SET name = ${updated.name},
                  avatar_json = ${encodeJson(updated.avatar)},
                  description = ${updated.description},
                  instructions = ${updated.instructions},
                  project_id = ${updated.projectId},
                  home_thread_id = ${updated.homeThreadId},
                  home_dir = ${updated.homeDir},
                  tidy_json = ${encodeJson(updated.tidy)},
                  patrol_json = ${encodeJson(updated.patrol)},
                  worker_model_json = ${updated.workerModelSelection ? encodeJson(updated.workerModelSelection) : null},
                  stale_after_days = ${nextStaleItems.days},
                  stale_items_on = ${nextStaleItems.on ? 1 : 0},
                  wrap_up_json = ${updated.wrapUp ? encodeJson(updated.wrapUp) : null},
                  work_limit_minutes = ${updated.workLimitMinutes ?? 0},
                  overrides_json = ${encodeJson(updated.overrides)},
                  paused = ${updated.paused ? 1 : 0},
                  role = ${updated.role === "lead" ? "lead" : "member"},
                  updated_at = ${updated.updatedAt}
              WHERE id = ${updated.id} AND deleted_at IS NULL
            `;
            if (updated.projectId !== existing.projectId) {
              yield* sql`
                UPDATE bot_collab_runs
                SET project_id = ${updated.projectId}
                WHERE coordinator_thread_id = ${updated.homeThreadId} AND status = 'active'
              `;
            }
            return updated;
          }),
        )
        .pipe(Effect.orDie);
      if (next !== null) yield* bumpSnapshot;
      return next;
    },
  );

  const removeBotOverrides: BotCollabStore["Service"]["removeBotOverrides"] = Effect.fn(
    "BotCollabStore.removeBotOverrides",
  )(function* (input) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<RawBotRow>`
            SELECT * FROM bot_collab_bots
            WHERE id = ${input.botId} AND deleted_at IS NULL
            LIMIT 1
          `;
          const existing = rows[0] ? decodeBot(rows[0]) : null;
          if (!existing) return [];
          const removed = existing.overrides.filter((key) => input.keys.includes(key));
          if (removed.length === 0) return removed;
          yield* sql`
            UPDATE bot_collab_bots
            SET overrides_json = ${encodeJson(
              existing.overrides.filter((key) => !input.keys.includes(key)),
            )},
                updated_at = ${input.updatedAt}
            WHERE id = ${input.botId} AND deleted_at IS NULL
          `;
          return removed;
        }),
      )
      .pipe(Effect.orDie);
  });

  const recordTidyRunCompletion: BotCollabStore["Service"]["recordTidyRunCompletion"] = Effect.fn(
    "BotCollabStore.recordTidyRunCompletion",
  )(function* (input) {
    const next = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<RawBotRow>`
            SELECT * FROM bot_collab_bots
            WHERE id = ${input.botId} AND deleted_at IS NULL
            LIMIT 1
          `;
          const existing = rows[0] ? decodeBot(rows[0]) : null;
          if (!existing) return null;
          const nextTidy: BotTidySettings = {
            ...existing.tidy,
            lastTidyAt: input.lastTidyAt,
            lastTidySummary: input.lastTidySummary,
          };
          yield* sql`
            UPDATE bot_collab_bots
            SET tidy_json = ${encodeJson(nextTidy)},
                updated_at = ${input.updatedAt}
            WHERE id = ${input.botId} AND deleted_at IS NULL
          `;
          return { ...existing, tidy: nextTidy, updatedAt: input.updatedAt };
        }),
      )
      .pipe(Effect.orDie);
    if (next !== null) yield* bumpSnapshot;
    return next;
  });

  const recordPatrolRunCompletion: BotCollabStore["Service"]["recordPatrolRunCompletion"] =
    Effect.fn("BotCollabStore.recordPatrolRunCompletion")(function* (input) {
      const next = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<RawBotRow>`
              SELECT * FROM bot_collab_bots
              WHERE id = ${input.botId} AND deleted_at IS NULL
              LIMIT 1
            `;
            const existing = rows[0] ? decodeBot(rows[0]) : null;
            if (!existing) return null;
            if (
              input.minCreatedAt !== undefined &&
              existing.patrol.lastPatrolAt !== null &&
              existing.patrol.lastPatrolAt >= input.minCreatedAt
            ) {
              return null;
            }
            const nextPatrol: BotPatrolSettings = {
              ...existing.patrol,
              lastPatrolAt: input.lastPatrolAt,
              lastPatrolLookedAt: input.lastPatrolLookedAt,
              lastPatrolFound: input.lastPatrolFound,
              ...(input.lastPatrolSummary !== undefined
                ? { lastPatrolSummary: input.lastPatrolSummary }
                : {}),
            };
            yield* sql`
              UPDATE bot_collab_bots
              SET patrol_json = ${encodeJson(nextPatrol)},
                  updated_at = ${input.updatedAt}
              WHERE id = ${input.botId} AND deleted_at IS NULL
            `;
            return { ...existing, patrol: nextPatrol, updatedAt: input.updatedAt };
          }),
        )
        .pipe(Effect.orDie);
      if (next !== null) yield* bumpSnapshot;
      return next;
    });

  const setRoutineTaskId: BotCollabStore["Service"]["setRoutineTaskId"] = Effect.fn(
    "BotCollabStore.setRoutineTaskId",
  )(function* (input) {
    const next = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<RawBotRow>`
            SELECT * FROM bot_collab_bots
            WHERE id = ${input.botId} AND deleted_at IS NULL
            LIMIT 1
          `;
          const existing = rows[0] ? decodeBot(rows[0]) : null;
          if (!existing) return null;
          if (input.kind === "tidy") {
            if (existing.tidy.taskId === input.taskId) return existing;
            const nextTidy: BotTidySettings = { ...existing.tidy, taskId: input.taskId };
            yield* sql`
              UPDATE bot_collab_bots
              SET tidy_json = ${encodeJson(nextTidy)},
                  updated_at = ${input.updatedAt}
              WHERE id = ${input.botId} AND deleted_at IS NULL
            `;
            return { ...existing, tidy: nextTidy, updatedAt: input.updatedAt };
          }
          if (existing.patrol.taskId === input.taskId) return existing;
          const nextPatrol: BotPatrolSettings = { ...existing.patrol, taskId: input.taskId };
          yield* sql`
            UPDATE bot_collab_bots
            SET patrol_json = ${encodeJson(nextPatrol)},
                updated_at = ${input.updatedAt}
            WHERE id = ${input.botId} AND deleted_at IS NULL
          `;
          return { ...existing, patrol: nextPatrol, updatedAt: input.updatedAt };
        }),
      )
      .pipe(Effect.orDie);
    if (next !== null) yield* bumpSnapshot;
    return next;
  });

  const softDeleteBot: BotCollabStore["Service"]["softDeleteBot"] = Effect.fn(
    "BotCollabStore.softDeleteBot",
  )(function* (botId, now) {
    const existing = yield* getBot(botId);
    if (!existing) return false;
    yield* sql`
      UPDATE bot_collab_bots
      SET deleted_at = ${now}, updated_at = ${now}
      WHERE id = ${botId} AND deleted_at IS NULL
    `.pipe(Effect.orDie);
    yield* bumpSnapshot;
    return true;
  });

  return {
    listBots,
    getBot,
    getBotByHomeThread,
    insertBot,
    reorderBots,
    updateBot,
    removeBotOverrides,
    insertTeamChange,
    getTeamChange,
    listTeamChanges,
    countTeamChangesSince,
    markTeamChangeUndone,
    recordTidyRunCompletion,
    recordPatrolRunCompletion,
    setRoutineTaskId,
    softDeleteBot,
  };
};
